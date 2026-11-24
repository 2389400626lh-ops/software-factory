import { Database } from "bun:sqlite";
import type { OpenSqlite } from "./sqlite.ts";

export const openSqlite: OpenSqlite = (path) => {
  const db = new Database(path);
  return {
    run(sql, params = []) {
      const r = db.query(sql).run(...(params as never[]));
      return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) };
    },
    all: (sql, params = []) => db.query(sql).all(...(params as never[])),
    close: () => db.close(),
  };
};
