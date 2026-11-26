import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { SqliteDatabase } from "kysely";

// The Node 24 driver. An entry point running under Node passes `open` to `openSqlite`
// (import it from `@agentrail/store/sqlite-node`). Never imported by the store itself.
export function open(path: string, options: { readOnly?: boolean } = {}): SqliteDatabase {
  const db = new DatabaseSync(path, { readOnly: options.readOnly === true });
  return {
    close: () => db.close(),
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        reader: stmt.columns().length > 0,
        all: (args) => stmt.all(...(args as SQLInputValue[])),
        run: (args) => stmt.run(...(args as SQLInputValue[])),
        iterate: (args) => stmt.iterate(...(args as SQLInputValue[])),
      };
    },
  };
}
