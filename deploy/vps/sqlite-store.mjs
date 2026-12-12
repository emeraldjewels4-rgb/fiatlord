// env.DB for the self-hosted host: the D1 price-snapshot store, replaced with
// hosted-free SQLite.
//
// The Worker uses exactly one table and three statements (see
// build/site-loveriver-entangle.schema.sql):
//
//   CREATE TABLE IF NOT EXISTS price_snapshot (...)
//   SELECT fetched_at, prices FROM price_snapshot WHERE id = 1
//   INSERT OR REPLACE INTO price_snapshot (id, fetched_at, prices) VALUES (1, ?, ?)
//
// The shim exposes only the D1 surface those statements use: prepare(),
// bind(), run(), first(). Everything the Worker does with the result -- the
// changes count, the read-after-write confirmation, the five-minute age gate --
// therefore keeps working unchanged.
//
// node:sqlite is synchronous; the methods are async only so the Worker's own
// awaits see the same promises D1 returns.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

class Statement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.args = [];
  }

  bind(...args) {
    this.args = args;
    return this;
  }

  async run() {
    const result = this.db.prepare(this.sql).run(...this.args);
    return {
      success: true,
      meta: { changes: Number(result.changes ?? 0) },
    };
  }

  async first() {
    return this.db.prepare(this.sql).get(...this.args) ?? null;
  }

  async all() {
    return this.db.prepare(this.sql).all(...this.args);
  }
}

export function openStore(dir) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "prices.sqlite"));
  // WAL keeps the read path from waiting on the mirror's write; the table is
  // one row, so there is nothing to vacuum.
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 5000");

  return {
    DB: {
      prepare(sql) {
        return new Statement(db, sql);
      },
    },
    close() {
      try {
        db.close();
      } catch {
        // already closed
      }
    },
  };
}
