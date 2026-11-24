import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { SqliteDatabase } from "kysely";

export function open(path: string): SqliteDatabase {
  const db = new DatabaseSync(path);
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
