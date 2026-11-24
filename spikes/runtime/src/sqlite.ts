// Runtime-neutral SQLite interface. Twin files implement it:
// sqlite.bun.ts (bun:sqlite) and sqlite.node.ts (node:sqlite).
export interface SqliteDb {
  run(sql: string, params?: readonly unknown[]): { changes: number; lastInsertRowid: number };
  all(sql: string, params?: readonly unknown[]): unknown[];
  close(): void;
}
export type OpenSqlite = (path: string) => SqliteDb;
