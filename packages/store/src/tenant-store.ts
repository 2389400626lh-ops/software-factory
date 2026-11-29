import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { verifyRlsCatalog } from "./tenant-catalog.ts";
import { hostedOperations, type TenantQuery, type TenantTransaction } from "./tenant-postgres.ts";
import type { EventStore, StoreTransaction } from "./types.ts";

export type TeamScope = Readonly<{ tenantId: string; teamId: string }>;
export function validatedScope(scope: TeamScope): TeamScope {
  const { tenantId, teamId } = scope;
  if (
    typeof tenantId !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(tenantId) ||
    typeof teamId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(teamId)
  )
    throw new Error("invalid tenant or team");
  return Object.freeze({ tenantId, teamId });
}
export function deriveTeamLockKey(tenantId: string, teamId: string) {
  validatedScope({ tenantId, teamId });
  return createHash("sha256")
    .update(tenantId)
    .update("\0")
    .update(teamId)
    .digest()
    .readBigInt64BE();
}
const setScope = "SELECT set_config('app.tenant_id',$1,true), set_config('app.team_id',$2,true)";

/** The caller owns a dedicated pool (sf_app for transactions or sf_provision for provisioning).
 * A broken COMMIT or ROLLBACK must never return a session of uncertain state to that pool. */
async function inScope<T>(
  pool: pg.Pool,
  scope: TeamScope,
  work: (query: TenantQuery) => Promise<T>,
) {
  const { tenantId, teamId } = validatedScope(scope);
  const key = deriveTeamLockKey(tenantId, teamId).toString();
  const client = await pool.connect();
  let reusable = false;
  let active = true;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    let result: T;
    try {
      await client.query(setScope, [tenantId, teamId]);
      await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
      result = await work(async (sql, args) => {
        if (!active) throw new Error("transaction has ended");
        return client.query(sql, args);
      });
    } catch (error) {
      active = false;
      await client.query("ROLLBACK");
      reusable = true;
      throw error;
    }
    active = false;
    if ((await client.query("COMMIT")).command !== "COMMIT")
      throw new Error("transaction was aborted");
    reusable = true;
    return result;
  } finally {
    active = false;
    client.release(!reusable);
  }
}

/** Birth an empty history with the canonical zero baseline. The engine journals its start
 * on initialization. The foreign keys forbid pre-existing history, and a second birth fails. */
export const provisionHostedTeam = (pool: pg.Pool, scope: TeamScope) =>
  inScope(pool, scope, async (query) => {
    await query("INSERT INTO hosted.team_versions(version) VALUES (4)");
  });

export class TenantScopedStore {
  readonly #pool: pg.Pool;
  private constructor(pool: pg.Pool) {
    this.#pool = pool;
  }
  static async open(pool: pg.Pool) {
    await verifyRlsCatalog(pool);
    return new TenantScopedStore(pool);
  }
  transaction<T>(scope: TeamScope, work: (tx: TenantTransaction) => Promise<T>) {
    return inScope(this.#pool, scope, async (query) => {
      const tx = hostedOperations(query);
      await tx.schema?.();
      return work(tx);
    });
  }
  /** Engine-facing view. The hosted service retains ownership of the shared pool. */
  bind(
    scope: TeamScope,
    verifyJournal: (tx: StoreTransaction) => Promise<{ baseline: unknown }>,
  ): EventStore {
    const bound = validatedScope(scope);
    return {
      transaction: (work) =>
        this.transaction(bound, async (tx) => {
          let published: { baseline: unknown } | undefined;
          // Core owns commit decoding and lineage verification. Check its first coordinator
          // publication inside the writing transaction, so an invalid baseline rolls back.
          const result = await work({
            ...tx,
            async put(bucket, key, value) {
              if (bucket === "authority" && key === "role") {
                const role = JSON.parse(value);
                if (role.role === "coordinator" && !(await tx.get(bucket, key))) published = role;
              }
              await tx.put(bucket, key, value);
            },
          });
          if (
            published &&
            !isDeepStrictEqual((await verifyJournal(tx)).baseline, published.baseline)
          )
            throw new Error("hosted journal baseline mismatch");
          return result;
        }),
      async close() {},
    };
  }
}
