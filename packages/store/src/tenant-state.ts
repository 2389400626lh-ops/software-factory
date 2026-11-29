import type { TenantQuery } from "./tenant-postgres.ts";
import { sideStateTables } from "./tenant-schema.ts";

export type SideStateTable = (typeof sideStateTables)[number];

/** All operations participate in the same team lock and transaction as the journal.
 * Callers may read/check/replace a lease or advance a cursor alongside admission atomically. */
export function tenantState(query: TenantQuery) {
  return (table: SideStateTable) => {
    if (!sideStateTables.includes(table)) throw new Error("unknown side-state table");
    const relation = `hosted.${table}`;
    return {
      async get(id: string): Promise<string | undefined> {
        return (await query(`SELECT value FROM ${relation} WHERE id=$1 AND holder IS NULL`, [id]))
          .rows[0]?.value;
      },
      async put(id: string, value: string) {
        const result = await query(
          `INSERT INTO ${relation} (id,value) VALUES ($1,$2)
          ON CONFLICT (tenant_id,team_id,id) DO UPDATE SET value=excluded.value WHERE ${table}.holder IS NULL`,
          [id, value],
        );
        if (!result.rowCount) throw new Error("record has a fenced holder");
      },
      async claim(id: string, value: string) {
        return (
          (
            await query(
              `INSERT INTO ${relation} (id,value) VALUES ($1,$2)
          ON CONFLICT (tenant_id,team_id,id) DO NOTHING`,
              [id, value],
            )
          ).rowCount === 1
        );
      },
      async take(id: string): Promise<string | undefined> {
        return (
          await query(`DELETE FROM ${relation} WHERE id=$1 AND holder IS NULL RETURNING value`, [
            id,
          ])
        ).rows[0]?.value;
      },
      async list(after: string | null, limit: number): Promise<{ id: string; value: string }[]> {
        return (
          await query<{ id: string; value: string }>(
            `SELECT id,value FROM ${relation} WHERE holder IS NULL AND ($1::text IS NULL OR id>$1) ORDER BY id LIMIT $2`,
            [after, limit],
          )
        ).rows;
      },
    };
  };
}

export interface StateFence {
  /** Lease, credential purpose or authorized session binding, from server context. */
  holder: string;
  epoch: number;
}

/** For outbox leases, replay nonces, broker registrations, challenges, join-token digests,
 * session holds and effector locks. Keys with multiple components use a JSON tuple.
 * Read and redemption check the live authority; expiry and a new reservation are atomic. */
export function fencedState(query: TenantQuery) {
  return (table: SideStateTable, fence: StateFence, now: number) => {
    if (!sideStateTables.includes(table)) throw new Error("unknown side-state table");
    const { holder, epoch } = fence;
    if (
      typeof holder !== "string" ||
      !holder ||
      !Number.isSafeInteger(epoch) ||
      epoch < 0 ||
      !Number.isSafeInteger(now)
    )
      throw new Error("invalid state fence");
    const relation = `hosted.${table}`;
    const live = "id=$1 AND holder=$2 AND epoch=$3 AND expires_at>$4";
    return {
      async reserve(id: string, value: string, expiresAt: number) {
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= now)
          throw new Error("invalid expiration");
        const result = await query(
          `INSERT INTO ${relation} (id,value,holder,epoch,expires_at) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (tenant_id,team_id,id) DO UPDATE SET value=excluded.value,holder=excluded.holder,
          epoch=excluded.epoch,expires_at=excluded.expires_at WHERE ${table}.expires_at <= $6`,
          [id, value, holder, epoch, expiresAt, now],
        );
        return result.rowCount === 1;
      },
      async read(id: string): Promise<string | undefined> {
        return (
          await query(`SELECT value FROM ${relation} WHERE ${live}`, [id, holder, epoch, now])
        ).rows[0]?.value;
      },
      async redeem(id: string): Promise<string | undefined> {
        return (
          await query(`DELETE FROM ${relation} WHERE ${live} RETURNING value`, [
            id,
            holder,
            epoch,
            now,
          ])
        ).rows[0]?.value;
      },
    };
  };
}
