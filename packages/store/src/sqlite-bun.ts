/// <reference types="bun" />
import { Database, type SQLQueryBindings } from "bun:sqlite";
import type { SqliteDatabase } from "kysely";

// The Bun driver. An entry point running under Bun passes `open` to `openSqlite`
// (import it from `@agentrail/store/sqlite-bun`). Never imported by the store itself.
// Read-only is a flag, not a `file:` URI with `mode=ro`: Bun's own SQLite build (Linux)
// doesn't parse URI filenames, so it would look for a file named `file:…`.
export function open(path: string, options: { readOnly?: boolean } = {}): SqliteDatabase {
  const db = new Database(
    path,
    options.readOnly ? { readonly: true, strict: true } : { create: true, strict: true },
  );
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
