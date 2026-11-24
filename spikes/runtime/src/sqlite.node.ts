import { DatabaseSync } from "node:sqlite";
import type { OpenSqlite } from "./sqlite.ts";

export const openSqlite: OpenSqlite = (path) => {
  const db = new DatabaseSync(path);
  return {
    run(sql, params = []) {
      const r = db.prepare(sql).run(...(params as never[]));
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
    },
    all: (sql, params = []) => db.prepare(sql).all(...(params as never[])),
    close: () => db.close(),
  };
};
