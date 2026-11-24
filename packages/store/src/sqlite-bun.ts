/// <reference types="bun" />
import { Database, type SQLQueryBindings } from "bun:sqlite";
import type { SqliteDatabase } from "kysely";

// The Bun driver. An entry point running under Bun passes `open` to `openSqlite`
// (import it from `@agentrail/store/sqlite-bun`). Never imported by the store itself.
export function open(path: string): SqliteDatabase {
  const db = new Database(path, { create: true, strict: true });
  return {
    close: () => db.close(),
    prepare(sql) {
      const stmt = db.query(sql);
      return {
        reader: stmt.columnNames.length > 0,
        all: (args) => stmt.all(...(args as SQLQueryBindings[])),
        run: (args) => stmt.run(...(args as SQLQueryBindings[])),
        iterate: (args) => stmt.iterate(...(args as SQLQueryBindings[])),
      };
    },
  };
}
