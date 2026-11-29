import { randomUUID } from "node:crypto";
import pg from "pg";
import { createHostedRole, hostedRoles, hostedSchemaDdl } from "../src/tenant-schema.ts";
import { TenantScopedStore } from "../src/tenant-store.ts";

export const pgUrl = process.env.SF_TEST_POSTGRES_URL;
export async function withHosted<T>(
  work: (ctx: {
    admin: pg.Pool;
    app: pg.Pool;
    lookup: pg.Pool;
    provision: pg.Pool;
    concurrent: pg.Pool;
    org: pg.Pool;
    store: TenantScopedStore;
  }) => Promise<T>,
) {
  if (!pgUrl) throw new Error("test Postgres URL required");
  const root = new pg.Client({ connectionString: pgUrl });
  await root.connect();
  const db = `sf_p3_30_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(pgUrl);
  url.pathname = `/${db}`;
  const pools: pg.Pool[] = [];
  const created: string[] = [];
  const password = `test-token-${randomUUID()}`;
  let installed = false;
  try {
    // Cluster roles are shared by test databases. Serialize fixtures, and remove only
    // roles created here. Never alter the permissions or passwords of existing roles.
    await root.query("SELECT pg_advisory_lock(170206,30)");
    for (const role of hostedRoles) {
      if ((await root.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role])).rowCount) continue;
      await root.query(`${createHostedRole(role)} PASSWORD '${password}'`);
      created.push(role);
    }
    await root.query(`CREATE DATABASE ${db}`);
    installed = true;
    const pool = (role?: string, max = 1) => {
      const target = new URL(url);
      if (role) {
        if (!target.hostname) target.hostname = "localhost";
        target.username = role;
        if (created.includes(role)) target.password = password;
      }
      const p = new pg.Pool({ connectionString: target.toString(), max });
      pools.push(p);
      return p;
    };
    const admin = pool();
    await admin.query(hostedSchemaDdl);
    const app = pool("sf_app");
    return await work({
      admin,
      app,
      lookup: pool("sf_lookup"),
      provision: pool("sf_provision"),
      concurrent: pool("sf_app", 4),
      org: pool("sf_org_writer"),
      store: await TenantScopedStore.open(app),
    });
  } finally {
    try {
      await Promise.all(pools.map((p) => p.end()));
      if (installed) await root.query(`DROP DATABASE ${db}`);
      for (const role of created) await root.query(`DROP ROLE ${role}`);
    } finally {
      await root.end();
    }
  }
}
