import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BitcoinDbClient,
  createBitcoinDbClient,
  MAX_SQL_LIMIT,
  SQLSERVER_QUERIES,
  sqlServerConfig,
} from "../src/bitcoin-db.ts";
import type { SqlConnection, SqlParameterType, SqlRequest } from "../src/bitcoin-db.ts";

const BLOCK_HASH = "11".repeat(32);
const PREVIOUS_HASH = "22".repeat(32);
const TXID = "33".repeat(32);
const SOURCE_TXID = "44".repeat(32);
const SCRIPT = "51";

interface RecordedParameter {
  name: string;
  type: SqlParameterType;
  value: unknown;
}

interface RecordedQuery {
  sql: string;
  parameters: RecordedParameter[];
}

function fakeDatabase(handler: (sql: string) => Record<string, unknown>[]) {
  const queries: RecordedQuery[] = [];
  let closed = false;
  const connection: SqlConnection = {
    request(): SqlRequest {
      const parameters: RecordedParameter[] = [];
      const request: SqlRequest = {
        input(name, type, value) {
          parameters.push({ name, type, value });
          return request;
        },
        async query<T>(sql: string): Promise<{ recordset: T[] }> {
          queries.push({ sql, parameters: [...parameters] });
          return { recordset: handler(sql) as T[] };
        },
      };
      return request;
    },
    async close() {
      closed = true;
    },
  };
  return { connection, queries, isClosed: () => closed };
}

function blockRow() {
  return {
    BlockId: 840_000,
    BlockchainFileId: 7,
    BlockVersion: 4,
    BlockHash: Buffer.from(BLOCK_HASH, "hex"),
    PreviousBlockHash: Buffer.from(PREVIOUS_HASH, "hex"),
    BlockTimestamp: new Date("2024-04-20T00:09:27.000Z"),
  };
}

function transactionRow() {
  return {
    BitcoinTransactionId: 99,
    BlockId: 840_000,
    TransactionHash: Buffer.from(TXID, "hex"),
    TransactionVersion: 2,
    TransactionLockTime: 0,
  };
}

test("SQL Server client exposes only fixed read-only statements", () => {
  for (const sql of Object.values(SQLSERVER_QUERIES)) {
    assert.match(sql, /^SELECT\s/);
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|MERGE|EXEC|ALTER|DROP|CREATE|TRUNCATE)\b/i);
  }
  const client = new BitcoinDbClient({ server: "db", database: "btc" });
  assert.equal(
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(client), "query"),
    undefined,
  );
  assert.equal(
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(client), "execute"),
    undefined,
  );
});

test("SQL Server client maps blocks, summaries, transactions, inputs and outputs", async () => {
  const database = fakeDatabase((sql) => {
    if (sql === SQLSERVER_QUERIES.blocks) return [blockRow()];
    if (sql === SQLSERVER_QUERIES.blockById) return [blockRow()];
    if (sql === SQLSERVER_QUERIES.blockByHash) return [blockRow()];
    if (sql === SQLSERVER_QUERIES.blockSummary) {
      return [
        {
          ...blockRow(),
          TransactionCount: 2,
          TransactionInputCount: 3,
          TotalInputBtc: "1.00000000",
          TransactionOutputCount: 2,
          TotalOutputBtc: "0.99900000",
          TransactionFeeBtc: "0.00100000",
          TotalUnspentOutputBtc: "0.50000000",
        },
      ];
    }
    if (sql === SQLSERVER_QUERIES.transactions) return [transactionRow()];
    if (sql === SQLSERVER_QUERIES.transactionByHash) return [transactionRow()];
    if (sql === SQLSERVER_QUERIES.transactionInputs) {
      return [
        {
          TransactionInputId: 501,
          BitcoinTransactionId: 99,
          SourceTransactionOutputId: 500,
          SourceTransactionHash: Buffer.from(SOURCE_TXID, "hex"),
          SourceTransactionOutputIndex: 1,
        },
      ];
    }
    if (sql === SQLSERVER_QUERIES.transactionOutputs) {
      return [
        {
          TransactionOutputId: 601,
          BitcoinTransactionId: 99,
          OutputIndex: 0,
          OutputValueBtc: "0.50000000",
          OutputScript: Buffer.from(SCRIPT, "hex"),
        },
      ];
    }
    if (sql === SQLSERVER_QUERIES.transactionSummary) {
      return [
        {
          ...transactionRow(),
          TransactionInputCount: 1,
          TotalInputBtc: "0.60000000",
          TransactionOutputCount: 1,
          TotalOutputBtc: "0.50000000",
          TransactionFeeBtc: "0.10000000",
          TotalUnspentOutputBtc: "0.50000000",
        },
      ];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  });

  const client = new BitcoinDbClient(
    { server: "db", database: "btc", user: "reader", password: "secret" },
    async (options) => {
      assert.equal(options.database, "btc");
      return database.connection;
    },
  );

  assert.deepEqual(await client.blocks(2), [
    {
      BlockId: 840_000,
      BlockchainFileId: 7,
      BlockVersion: 4,
      BlockHash: BLOCK_HASH,
      PreviousBlockHash: PREVIOUS_HASH,
      BlockTimestamp: "2024-04-20T00:09:27.000Z",
    },
  ]);
  assert.equal(database.queries[0]!.sql, SQLSERVER_QUERIES.blocks);
  assert.deepEqual(database.queries[0]!.parameters, [
    { name: "limit", type: "int", value: 2 },
  ]);

  assert.deepEqual(await client.block(840_000), {
    block: {
      BlockId: 840_000,
      BlockchainFileId: 7,
      BlockVersion: 4,
      BlockHash: BLOCK_HASH,
      PreviousBlockHash: PREVIOUS_HASH,
      BlockTimestamp: "2024-04-20T00:09:27.000Z",
    },
    summary: {
      BlockId: 840_000,
      BlockchainFileId: 7,
      BlockVersion: 4,
      BlockHash: BLOCK_HASH,
      PreviousBlockHash: PREVIOUS_HASH,
      BlockTimestamp: "2024-04-20T00:09:27.000Z",
      TransactionCount: 2,
      TransactionInputCount: 3,
      TotalInputBtc: "1.00000000",
      TransactionOutputCount: 2,
      TotalOutputBtc: "0.99900000",
      TransactionFeeBtc: "0.00100000",
      TotalUnspentOutputBtc: "0.50000000",
    },
  });
  assert.deepEqual(database.queries[1]!.parameters, [
    { name: "id", type: "bigint", value: 840_000 },
  ]);
  assert.deepEqual(database.queries[2]!.parameters, [
    { name: "id", type: "bigint", value: 840_000 },
  ]);

  assert.deepEqual(await client.block(BLOCK_HASH), {
    block: {
      BlockId: 840_000,
      BlockchainFileId: 7,
      BlockVersion: 4,
      BlockHash: BLOCK_HASH,
      PreviousBlockHash: PREVIOUS_HASH,
      BlockTimestamp: "2024-04-20T00:09:27.000Z",
    },
    summary: {
      BlockId: 840_000,
      BlockchainFileId: 7,
      BlockVersion: 4,
      BlockHash: BLOCK_HASH,
      PreviousBlockHash: PREVIOUS_HASH,
      BlockTimestamp: "2024-04-20T00:09:27.000Z",
      TransactionCount: 2,
      TransactionInputCount: 3,
      TotalInputBtc: "1.00000000",
      TransactionOutputCount: 2,
      TotalOutputBtc: "0.99900000",
      TransactionFeeBtc: "0.00100000",
      TotalUnspentOutputBtc: "0.50000000",
    },
  });
  assert.equal(database.queries[3]!.sql, SQLSERVER_QUERIES.blockByHash);
  assert.deepEqual(database.queries[3]!.parameters, [
    { name: "hash", type: "varbinary32", value: Buffer.from(BLOCK_HASH, "hex") },
  ]);

  assert.deepEqual(await client.transactions(840_000, 5), [
    {
      BitcoinTransactionId: 99,
      BlockId: 840_000,
      TransactionHash: TXID,
      TransactionVersion: 2,
      TransactionLockTime: 0,
    },
  ]);
  assert.deepEqual(database.queries[5]!.parameters, [
    { name: "blockId", type: "bigint", value: 840_000 },
    { name: "limit", type: "int", value: 5 },
  ]);

  assert.deepEqual(await client.transaction(TXID), {
    transaction: {
      BitcoinTransactionId: 99,
      BlockId: 840_000,
      TransactionHash: TXID,
      TransactionVersion: 2,
      TransactionLockTime: 0,
    },
    inputs: [
      {
        TransactionInputId: 501,
        BitcoinTransactionId: 99,
        SourceTransactionOutputId: 500,
        SourceTransactionHash: SOURCE_TXID,
        SourceTransactionOutputIndex: 1,
      },
    ],
    outputs: [
      {
        TransactionOutputId: 601,
        BitcoinTransactionId: 99,
        OutputIndex: 0,
        OutputValueBtc: "0.50000000",
        OutputScript: SCRIPT,
      },
    ],
    summary: {
      BitcoinTransactionId: 99,
      BlockId: 840_000,
      TransactionHash: TXID,
      TransactionVersion: 2,
      TransactionLockTime: 0,
      TransactionInputCount: 1,
      TotalInputBtc: "0.60000000",
      TransactionOutputCount: 1,
      TotalOutputBtc: "0.50000000",
      TransactionFeeBtc: "0.10000000",
      TotalUnspentOutputBtc: "0.50000000",
    },
  });
  assert.deepEqual(database.queries[7]!.parameters, [
    { name: "hash", type: "varbinary32", value: Buffer.from(TXID, "hex") },
  ]);

  await client.close();
  assert.equal(database.isClosed(), true);
});

test("SQL Server client validates fixed-query inputs before connecting", async () => {
  let connected = false;
  const client = new BitcoinDbClient({ server: "db", database: "btc" }, async () => {
    connected = true;
    throw new Error("must not connect");
  });

  await assert.rejects(() => client.blocks(0), /1 to 1000/);
  await assert.rejects(() => client.blocks(MAX_SQL_LIMIT + 1), /1 to 1000/);
  await assert.rejects(() => client.blocks(1.5), /1 to 1000/);
  await assert.rejects(() => client.transactions("height"), /block id/);
  await assert.rejects(() => client.block("not-a-block"), /block id/);
  await assert.rejects(() => client.transaction("abc"), /64 hex/);
  assert.equal(connected, false);
});

test("SQL Server client reports missing rows", async () => {
  const database = fakeDatabase((sql) =>
    sql === SQLSERVER_QUERIES.blockByHash ? [] : [],
  );
  const client = new BitcoinDbClient(
    { server: "db", database: "btc" },
    async () => database.connection,
  );
  await assert.rejects(() => client.block(BLOCK_HASH), /no block/);
  await assert.rejects(() => client.transaction(TXID), /no transaction/);
});

test("SQL Server driver configuration requests read-only access", () => {
  const config = sqlServerConfig({
    server: "db.example",
    database: "bitcoin",
    user: "reader",
    password: "secret",
    port: 1433,
    encrypt: true,
    trustServerCertificate: true,
    connectTimeoutMs: 5_000,
    requestTimeoutMs: 15_000,
  });
  assert.equal(config.options.readOnlyIntent, true);
  assert.equal(config.options.encrypt, true);
  assert.equal(config.options.trustServerCertificate, true);
  assert.equal(config.options.appName, "loveriver-entangle");
  assert.equal(config.user, "reader");
  assert.equal(config.password, "secret");
  assert.equal(config.port, 1433);
  assert.equal(config.connectionTimeout, 5_000);
  assert.equal(config.requestTimeout, 15_000);
});

test("SQL Server environment configuration fails closed", () => {
  assert.throws(
    () => createBitcoinDbClient({}),
    /BITCOIN_DB_DATABASE is required/,
  );
  assert.throws(
    () =>
      createBitcoinDbClient({
        BITCOIN_DB_DATABASE: "bitcoin",
        BITCOIN_DB_SERVER: "db",
        BITCOIN_DB_USER: "reader",
      }),
    /BITCOIN_DB_USER and BITCOIN_DB_PASSWORD/,
  );
  assert.throws(
    () => createBitcoinDbClient({ BITCOIN_DB_DATABASE: "bitcoin", BITCOIN_DB_SERVER: "db", BITCOIN_DB_PORT: "0" }),
    /BITCOIN_DB_PORT/,
  );
  assert.throws(
    () =>
      createBitcoinDbClient({
        BITCOIN_DB_DATABASE: "bitcoin",
        BITCOIN_DB_SERVER: "db",
        BITCOIN_DB_ENCRYPT: "sometimes",
      }),
    /BITCOIN_DB_ENCRYPT/,
  );
  assert.throws(
    () =>
      createBitcoinDbClient({
        BITCOIN_DB_DATABASE: "bitcoin",
        BITCOIN_DB_SERVER: "db",
        BITCOIN_DB_PORT: "1433",
        BITCOIN_DB_INSTANCE: "SQLEXPRESS",
      }),
    /not both/,
  );
});
