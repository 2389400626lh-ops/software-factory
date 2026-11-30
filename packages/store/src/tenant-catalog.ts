import type pg from "pg";
import { hostedRoles, teamTables } from "./tenant-schema.ts";

// Compare PostgreSQL's deparsed expressions exactly, including the setting names and
// casts. An additional permissive policy or changed expression requires migration review.
const tenantDefault = "(NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid";
const teamDefault = "NULLIF(current_setting('app.team_id'::text, true), ''::text)";
const tenant = `(tenant_id = ${tenantDefault})`;
const team = `(${tenant} AND (team_id = ${teamDefault}))`;
const tenantTables = ["org_config", "tenant_placements"];

function expectedPolicy(table: string, name: string) {
  if (table === "org_config") {
    if (name === "org_read") return ["sf_app", "SELECT", tenant, ""];
    if (name === "org_write") return ["sf_org_writer", "ALL", tenant, tenant];
  } else if (table === "tenant_placements") {
    if (name === "tenant_rows") return ["sf_app", "ALL", tenant, tenant];
  } else if (table === "team_versions") {
    if (name === "team_read") return ["sf_app", "SELECT", team, ""];
    if (name === "team_birth") return ["sf_provision", "INSERT", "", team];
  } else if (teamTables.includes(table) && name === "team_rows")
    return ["sf_app", "ALL", team, team];
  return undefined;
}

/** Fail closed on drift, including new tables and policies. Use one read-only snapshot for
 * the complete boot check. The migration owner coordinates schema changes with deployment. */
export async function verifyRlsCatalog(pool: pg.Pool) {
  const client = await pool.connect();
  let complete = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows: roles } = await client.query(
      `SELECT rolname,
      rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication
      OR EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid)
      OR has_schema_privilege(r.oid,'hosted','CREATE')
      OR has_schema_privilege(r.oid,'sf_routing','CREATE')
      OR has_schema_privilege(r.oid,'public','CREATE')
      OR has_database_privilege(r.oid,current_database(),'CREATE,TEMPORARY') AS privileged,
      obj_description('hosted'::regnamespace,'pg_namespace') AS deployment,
      current_user AS runtime, session_user AS login FROM pg_roles r WHERE rolname=ANY($1)`,
      [hostedRoles],
    );
    if (
      roles.length !== hostedRoles.length ||
      roles.some(
        (r) =>
          r.deployment !== "agentrail hosted schema version 4" ||
          r.privileged ||
          r.runtime !== "sf_app" ||
          r.login !== "sf_app",
      )
    )
      throw new Error("unsafe hosted role");

    const { rows } =
      await client.query(`SELECT c.relname,c.relkind,c.relrowsecurity,c.relforcerowsecurity,
      c.relispartition, i.inhparent IS NOT NULL AS inherits,
      c.reloptions @> ARRAY['security_invoker=true'] OR c.reloptions @> ARRAY['security_invoker=on'] AS invoker,
      n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      LEFT JOIN pg_inherits i ON i.inhrelid=c.oid
      WHERE (n.nspname='hosted' AND c.relkind NOT IN ('i','I')) OR
      (i.inhparent IN (SELECT oid FROM pg_class WHERE relnamespace='hosted'::regnamespace) AND c.relkind <> 'i') OR
      (c.relkind IN ('v','m') AND n.nspname NOT IN ('pg_catalog','information_schema')
        AND has_schema_privilege(current_user,n.oid,'USAGE') AND (has_any_column_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE') OR has_table_privilege(current_user,c.oid,'DELETE')))`);
    const names = new Set([...teamTables, ...tenantTables]);
    for (const r of rows) {
      if (r.relkind === "v" && r.invoker) continue;
      if (
        r.relkind !== "r" ||
        r.nspname !== "hosted" ||
        !names.delete(r.relname) ||
        r.relispartition ||
        r.inherits ||
        !r.relrowsecurity ||
        !r.relforcerowsecurity
      )
        throw new Error(`unsafe hosted relation: ${r.relname}`);
    }
    if (names.size) throw new Error("missing hosted relations");
    const { rows: columns } = await client.query(`
      SELECT c.relname, a.attname, a.attnotnull, a.attgenerated,
        a.atttypid::regtype::text AS type, pg_get_expr(d.adbin,d.adrelid) AS default_expr
      FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
      LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE c.relnamespace='hosted'::regnamespace AND c.relkind='r'
        AND a.attnum>0 AND NOT a.attisdropped AND a.attname IN ('tenant_id','team_id')`);
    const expectedColumns = new Set([
      ...[...teamTables, ...tenantTables].map((name) => `${name}.tenant_id`),
      ...teamTables.map((name) => `${name}.team_id`),
    ]);
    for (const column of columns) {
      const key = `${column.relname}.${column.attname}`;
      const isTenant = column.attname === "tenant_id";
      if (
        !expectedColumns.delete(key) ||
        !column.attnotnull ||
        column.attgenerated !== "" ||
        column.type !== (isTenant ? "uuid" : "text") ||
        column.default_expr !== (isTenant ? tenantDefault : teamDefault)
      )
        throw new Error(`unsafe hosted scope column: ${key}`);
    }
    if (expectedColumns.size) throw new Error("missing hosted scope column");
    const { rows: policies } =
      await client.query(`SELECT tablename,policyname,roles::text[],cmd,permissive,qual,with_check
      FROM pg_policies WHERE schemaname='hosted'`);
    if (policies.length !== teamTables.length + 4)
      throw new Error("hosted policy inventory mismatch");
    for (const p of policies) {
      const expected = expectedPolicy(p.tablename, p.policyname);
      const actual = [p.roles.join(","), p.cmd, p.qual ?? "", p.with_check ?? ""];
      if (!expected || p.permissive !== "PERMISSIVE" || expected.some((v, i) => actual[i] !== v))
        throw new Error(`unsafe hosted policy: ${p.tablename}.${p.policyname}`);
    }
    // Check effective privileges, including column grants (which can confer DML
    // independently of a table grant), PUBLIC grants and ownership.
    const { rows: grants } = await client.query(
      `SELECT relname,rolname,priv,has_table_privilege(r.oid,c.oid,priv) AS full_grant,
      CASE WHEN priv IN ('SELECT','INSERT','UPDATE','REFERENCES') THEN has_any_column_privilege(r.oid,c.oid,priv)
        ELSE has_table_privilege(r.oid,c.oid,priv) END AS allowed
      FROM pg_class c CROSS JOIN pg_roles r CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) priv
      WHERE c.relnamespace='hosted'::regnamespace AND c.relkind='r' AND r.rolname=ANY($1)`,
      [hostedRoles],
    );
    for (const { relname, rolname, priv, allowed, full_grant } of grants) {
      const dml = ["SELECT", "INSERT", "UPDATE", "DELETE"].includes(priv);
      const expected =
        (rolname === "sf_app" &&
          (priv === "SELECT" ||
            (relname !== "org_config" && relname !== "team_versions" && dml))) ||
        (rolname === "sf_org_writer" && relname === "org_config" && dml) ||
        (rolname === "sf_provision" && relname === "team_versions" && priv === "INSERT");
      if (allowed !== expected || full_grant !== expected)
        throw new Error(`unexpected ${rolname} privilege on ${relname}`);
    }
    const {
      rows: [routing],
    } = await client.query(`WITH routing AS (
        SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='sf_routing' AND c.relname='credentials'
      ), resolver AS (
        SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='sf_routing' AND p.proname='resolve'
      ) SELECT
      has_schema_privilege('sf_app','sf_routing','USAGE') OR
      has_schema_privilege('sf_lookup','hosted','USAGE') OR
      has_any_column_privilege('sf_lookup',(SELECT oid FROM routing),'SELECT,INSERT,UPDATE,REFERENCES') OR
      has_table_privilege('sf_lookup',(SELECT oid FROM routing),'DELETE,TRUNCATE,TRIGGER') OR
      NOT has_function_privilege('sf_lookup',(SELECT oid FROM resolver),'EXECUTE') OR
      EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE p.prosecdef AND has_schema_privilege('sf_app',n.oid,'USAGE')
        AND has_function_privilege('sf_app',p.oid,'EXECUTE') AND n.nspname <> 'pg_catalog') AS unsafe`);
    if (routing?.unsafe !== false) throw new Error("unsafe routing or function privilege");
    await client.query("COMMIT");
    complete = true;
  } finally {
    client.release(!complete);
  }
}
