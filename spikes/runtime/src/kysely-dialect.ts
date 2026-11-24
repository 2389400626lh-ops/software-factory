import {
  CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type QueryResult,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from "kysely";
import type { SqliteDb } from "./sqlite.ts";

class Conn implements DatabaseConnection {
  readonly #db: SqliteDb;
  constructor(db: SqliteDb) {
    this.#db = db;
  }
  async executeQuery<R>(q: CompiledQuery): Promise<QueryResult<R>> {
    const isRead = /^\s*(select|with|pragma)/i.test(q.sql) || /\breturning\b/i.test(q.sql);
    if (isRead) return { rows: this.#db.all(q.sql, q.parameters) as R[] };
    const r = this.#db.run(q.sql, q.parameters);
    return { rows: [], numAffectedRows: BigInt(r.changes), insertId: BigInt(r.lastInsertRowid) };
  }
  // biome-ignore lint/correctness/useYield: not used in the spike
  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error("streaming unsupported");
  }
}

class Drv implements Driver {
  readonly #conn: Conn;
  readonly #db: SqliteDb;
  constructor(db: SqliteDb) {
    this.#db = db;
    this.#conn = new Conn(db);
  }
  async init() {}
  async acquireConnection() {
    return this.#conn;
  }
  async beginTransaction(c: DatabaseConnection) {
    await c.executeQuery(CompiledQuery.raw("begin"));
  }
  async commitTransaction(c: DatabaseConnection) {
    await c.executeQuery(CompiledQuery.raw("commit"));
  }
  async rollbackTransaction(c: DatabaseConnection) {
    await c.executeQuery(CompiledQuery.raw("rollback"));
  }
  async releaseConnection() {}
  async destroy() {
    this.#db.close();
  }
}

export const sqliteDialect = (db: SqliteDb): Dialect => ({
  createAdapter: () => new SqliteAdapter(),
  createDriver: () => new Drv(db),
  createIntrospector: (k) => new SqliteIntrospector(k),
  createQueryCompiler: () => new SqliteQueryCompiler(),
});
